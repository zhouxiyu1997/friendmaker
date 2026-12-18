# This file was automatically generated for projects
# without default 'CMakeLists.txt' file.

FILE(GLOB_RECURSE app_sources ${CMAKE_SOURCE_DIR}/src/*.*)

idf_component_register(SRCS ${app_sources})

target_compile_definitions(${COMPONENT_LIB} PRIVATE SWITCH_AUTO_DRAW_USE_CLASSIC_BT=1)

if(SWITCH_LITE)
	target_compile_definitions(${COMPONENT_LIB} PRIVATE SWITCH_LITE=1)
endif()

if(SWITCH_2)
	target_compile_definitions(${COMPONENT_LIB} PRIVATE SWITCH_2=1)
endif()
